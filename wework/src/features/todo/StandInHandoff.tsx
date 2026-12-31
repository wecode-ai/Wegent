import { useContext, useMemo, useState, type ReactNode } from 'react'
import { ArrowUpRight } from 'lucide-react'
import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import type { ActivityResultGroup } from '@wegent/collaboration/conversation'
import type { ActionMenuItem } from '@/components/common/ActionMenu'
import { Button } from '@wegent/collaboration/markdown/Button'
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
import { TaskUpdateCard, PreviousUpdates } from './TaskUpdateCard'
import { createHandoffSession, HandoffContext, useHandoffEdit } from './standInHandoffSession'
import { handoffPreview, handoffState, handoffSuggestions, receiptRun } from './standInHandoffModel'
import type { collectStandInOverview } from './standInWork'

export function StandInHandoffSession({ children }: { children: ReactNode }) {
  const [session] = useState(createHandoffSession)
  return <HandoffContext.Provider value={session}>{children}</HandoffContext.Provider>
}

type Props = {
  item: RuntimeTaskReminderItem
  content: string
  truncated?: boolean
  receipt?: {
    messageId: string
    original: ReactNode
    createdAt: string
    group: ActivityResultGroup
  }
  expected: number
  readOnly?: boolean
  onOpenTask?(address: RuntimeTaskAddress): void | Promise<void>
}

export function StandInActivityResult({
  activity,
  group,
  original,
  message,
  userId,
  deviceId,
  findWork,
  onOpenTask,
  readOnly,
}: Pick<Props, 'onOpenTask' | 'readOnly'> & {
  original: ReactNode
  group: ActivityResultGroup
  activity: WorkbenchMessage
  message: WorkbenchMessage
  userId: number
  deviceId: string
  findWork: ReturnType<typeof collectStandInOverview>['findWork']
}) {
  const source = activity.source
  const item = typeof source?.taskId === 'string' ? findWork(deviceId, source.taskId) : undefined
  const origin = item?.task.runtimeHandle?.origin as Record<string, unknown> | undefined
  if (
    !item ||
    origin?.initiatedBy !== 'stand_in' ||
    origin.roleDelegation ||
    (origin.userId != null && origin.userId !== userId)
  )
    return (
      <>
        {original}
        <PreviousUpdates group={group} />
      </>
    )
  const expected = receiptRun(item, source?.handoffAt, activity.createdAt)
  return (
    <StandInHandoff
      key={item.key + expected}
      item={item}
      expected={expected}
      content={message.content}
      truncated={message.contentTruncated}
      receipt={{ messageId: message.id, original, createdAt: message.createdAt, group }}
      onOpenTask={onOpenTask}
      readOnly={readOnly}
    />
  )
}

const hit = 'max-md:min-w-11'

export function StandInHandoff({
  item,
  expected,
  content,
  truncated,
  receipt,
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
    beginEdit,
    cancelEdit,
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
  const waiting = status === 'waiting'
  const statusLabel =
    pending && later && receipt
      ? t('standIn.handoff.deferred')
      : pending && busy
        ? t(`standIn.handoff.${delivery}`)
        : !current
          ? t('standIn.handoff.updated')
          : t(`standIn.report.${status}`)
  const taskLabel = t(waiting ? 'standIn.handoff.pending' : 'standIn.handoff.open')
  const links: ActionMenuItem[] = []
  const suggestions: ActionMenuItem[] = []
  if (onOpenTask) {
    const needsTask = receipt && !later && (waiting || (pending && !canSend))
    const target = needsTask ? suggestions : links
    target.push({
      label: taskLabel,
      testId: receipt ? 'stand-in-handoff-open' : 'stand-in-report-open',
      onSelect: () => open(() => onOpenTask(item.address)),
    })
  }
  if (issue)
    links.push({
      label: t('standIn.workspace.open_issue'),
      testId: receipt ? 'stand-in-handoff-issue' : 'stand-in-report-issue',
      onSelect: () => open(() => openWeworkScheme(issue)),
    })
  if (change && current)
    links.push({
      label: `${change.host} · ${change.kind} #${change.number}`,
      testId: 'stand-in-handoff-change',
      onSelect: () => open(() => openExternalUrl(change.changeRequestUrl)),
    })

  const editing = canSend && draft != null && delivery !== 'submitted'
  if (canSend && !busy && !editing && !later) {
    choices.forEach((choice, index) =>
      suggestions.push({
        label: receipt ? t('standIn.handoff.reviewChoice', { label: choice.label }) : choice.label,
        testId: `stand-in-handoff-choice-${index}`,
        onSelect: () => beginEdit(choice.draft),
      })
    )
    suggestions.push({
      label: t(choices.length ? 'standIn.handoff.custom' : 'standIn.handoff.continue'),
      testId: 'stand-in-handoff-continue',
      onSelect: () => beginEdit(choices.length ? '' : t('standIn.handoff.retryDraft')),
    })
  }
  const actions = (
    <>
      {editing ? (
        <div className="space-y-2">
          <label className="block space-y-1">
            <span>{t(publicIssue ? 'standIn.handoff.issueReview' : 'standIn.handoff.review')}</span>
            <Textarea
              data-testid="stand-in-handoff-draft"
              rows={3}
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
              onClick={cancelEdit}
            >
              {t('standIn.handoff.cancel')}
            </Button>
          </div>
          {delivery === 'failed' && <span role="alert">{t('standIn.handoff.failed')}</span>}
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-2 empty:hidden">
          {(receipt ? suggestions.slice(0, 1) : suggestions).map(
            ({ testId, label, onSelect }, index) => (
              <Button
                key={testId}
                type="button"
                className={hit + ' h-auto max-w-full whitespace-normal break-words py-1 text-left'}
                variant={index ? 'outline' : 'primary'}
                size="sm"
                data-testid={testId}
                onClick={onSelect}
              >
                {label}
              </Button>
            )
          )}
          {pending &&
            !busy &&
            (later ? (
              <>
                {!receipt && (
                  <span className="text-text-secondary">{t('standIn.handoff.kept')}</span>
                )}
                <Button
                  type="button"
                  size="sm"
                  className={hit}
                  variant="ghost"
                  data-testid="stand-in-handoff-resume"
                  onClick={() =>
                    choices.length || !canSend
                      ? update({})
                      : beginEdit(t('standIn.handoff.retryDraft'))
                  }
                >
                  {t('standIn.handoff.resume')}
                </Button>
              </>
            ) : (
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
            ))}
        </div>
      )}
      {openError && <p role="alert">{t('standIn.report.notReady')}</p>}
    </>
  )
  return (
    <div className="text-sm" data-testid="stand-in-handoff" data-status={status}>
      {receipt ? (
        <TaskUpdateCard
          {...receipt}
          title={item.task.title}
          summary={handoffPreview(content) || t('standIn.handoff.details')}
          status={statusLabel}
          attention={pending || waiting}
          menu={[...suggestions.slice(1), ...links]}
        >
          {actions}
        </TaskUpdateCard>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <span role="status">{statusLabel}</span>
            <span className="min-w-0 flex-1 truncate text-text-secondary" title={item.task.title}>
              {item.task.title}
            </span>
            {links.map(({ testId, label, onSelect }) => (
              <Button
                type="button"
                key={testId}
                variant="ghost"
                size="sm"
                className={hit}
                data-testid={testId}
                onClick={onSelect}
              >
                {label}
                <ArrowUpRight aria-hidden />
              </Button>
            ))}
          </div>
          {actions}
        </>
      )}
    </div>
  )
}
