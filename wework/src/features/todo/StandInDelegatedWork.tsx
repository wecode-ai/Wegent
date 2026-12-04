import { useState } from 'react'
import { Bot, ChevronRight } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import { getRuntimeTaskReminderKey } from '@/features/workbench/runtimeTaskReminders'
import { useRuntimeInteractions } from '@/features/notifications/RuntimeInteractionsContext'
import { RuntimeInteractionReply } from '@/features/notifications/RuntimeInteractionReply'
import { canReplyToInteraction } from '@/features/notifications/runtimeInteractions'
import type { RuntimeTaskAddress } from '@/types/api'
import {
  WORKSPACE_ACTIVITY_ROW_CLASS,
  WorkspaceActivityRowContent,
} from '@/components/chat/WorkspaceActivityRowContent'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import {
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger,
} from '@wegent/collaboration/controls/Collapsible'
import { Button } from '@wegent/collaboration/markdown/Button'
import {
  actionableStatuses,
  activeStandInAncestors,
  standInBranchStatus,
  activeStatuses,
  type Branch,
} from './standInDelegatedBranches'

type Props = {
  branches: Branch[]
  inSidebar?: boolean
  readOnly?: boolean
  expanded: boolean
  onExpandedChange(expanded: boolean): void
  taskId: string
  onOpenTask?(address: RuntimeTaskAddress): void | Promise<void>
  onCancel(root: string, branch?: { taskId: string; dispatcherDeviceId: string }): Promise<void>
  onRetry(branch: Branch): Promise<void>
}

export function StandInDelegatedWork({
  branches: current,
  inSidebar,
  readOnly = false,
  expanded,
  onExpandedChange,
  taskId,
  onOpenTask,
  onCancel,
  onRetry,
}: Props) {
  const { t } = useTranslation('common')
  const interactions = useRuntimeInteractions()
  const [replyId, setReplyId] = useState<string | null>(null)
  const [cancellation, setCancellation] = useState<{ root: string; branch?: Branch }>()
  const [cancelPending, setCancelPending] = useState(false)
  const [cancelFailed, setCancelFailed] = useState(false)
  const [retryPending, setRetryPending] = useState<string>()
  const [retryFailed, setRetryFailed] = useState<string>()
  const branchTitles = new Map(current.map(branch => [branch.taskId, branch.title]))

  const activeAncestors = activeStandInAncestors(current)
  const statusFor = (row: Branch) => standInBranchStatus(row, activeAncestors)
  const statuses = current.map(statusFor)
  const cancelledCount = statuses.filter(status => status === 'cancelled').length
  const groupCancelled =
    statuses.every(status => status === 'cancelled') ||
    (!current.some(row => activeStatuses.includes(row.status)) &&
      current.some(row => row.cancelGroup))
  const summary =
    (
      [
        'waiting',
        'retrying',
        'running',
        'waitingForDevice',
        'waitingForParent',
        'waitingChildren',
        'blockedByDependency',
        'waitingForDependencies',
        'cancelling',
        'cancellingWaitingForDevice',
        'failed',
        'cancelled',
      ] as const
    ).find(status => statuses.includes(status)) ?? 'completed'
  const progress = t('standIn.delegation.progress', {
    completed: statuses.filter(status => status === 'completed').length,
    total: statuses.length,
  })
  const statusLabel =
    summary !== 'completed' || groupCancelled
      ? t(`standIn.delegation.${groupCancelled ? 'delegationCancelled' : summary}`)
      : null
  const partialCancellation =
    cancelledCount > 0 && !groupCancelled && summary !== 'cancelled'
      ? t('standIn.delegation.cancelledCount', { count: cancelledCount })
      : null
  const rows: Branch[] = []
  function addBranch(parentId: string) {
    const children = current
      .filter(task => task.parentId === parentId && !rows.includes(task))
      .sort(
        (left, right) => left.createdAt - right.createdAt || left.taskId.localeCompare(right.taskId)
      )
    for (const row of children) {
      rows.push(row)
      addBranch(row.taskId)
    }
  }
  addBranch(taskId)
  const canCancel = (branch: Branch) => !readOnly && actionableStatuses.includes(statusFor(branch))
  const requestCancel = (branch?: Branch) => {
    if (readOnly) return
    setCancelFailed(false)
    setCancellation({ root: current[0].root, branch })
  }
  const confirmCancel = async () => {
    if (readOnly || !cancellation || cancelPending) return
    setCancelPending(true)
    try {
      await onCancel(cancellation.root, cancellation.branch)
      setCancellation(undefined)
    } catch {
      setCancelFailed(true)
    } finally {
      setCancelPending(false)
    }
  }
  const retryBranch = async (branch: Branch) => {
    if (readOnly) return
    setRetryFailed(undefined)
    setRetryPending(branch.taskId)
    try {
      await onRetry(branch)
    } catch {
      setRetryFailed(branch.taskId)
    } finally {
      setRetryPending(undefined)
    }
  }

  return (
    <CollapsibleRoot
      open={expanded}
      onOpenChange={onExpandedChange}
      className={inSidebar ? 'text-sm' : 'group my-3 rounded-xl border border-border text-sm'}
      data-testid="stand-in-delegated-work"
      data-delegation-root={current[0].root}
    >
      <CollapsibleTrigger
        className={
          inSidebar
            ? WORKSPACE_ACTIVITY_ROW_CLASS + ' [&>.collapsible-chevron]:order-last'
            : 'min-h-11 px-3 md:min-h-10'
        }
        data-testid="stand-in-delegated-work-toggle"
      >
        {inSidebar ? (
          <WorkspaceActivityRowContent
            icon={
              <Bot aria-hidden="true" className="mt-0.5 size-6 shrink-0 p-1 text-text-secondary" />
            }
            title={current[0].title}
            status={statusLabel ?? progress}
            detail={
              statusLabel
                ? [progress, partialCancellation].filter(Boolean).join(' · ')
                : t('standIn.delegation.branchCount', { count: statuses.length })
            }
          />
        ) : (
          <>
            <Bot aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
            <span className="min-w-0 flex-1 break-words font-medium">
              {t('standIn.delegation.title')}
            </span>
            <span className="shrink-0 text-xs text-text-secondary">{progress}</span>
            {partialCancellation && (
              <span className="shrink-0 text-xs text-text-secondary">{partialCancellation}</span>
            )}
            {statusLabel && (
              <span className="max-w-[52%] shrink-0 text-right text-xs text-text-secondary">
                {statusLabel}
              </span>
            )}
          </>
        )}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ul
          className={
            inSidebar
              ? 'max-h-56 overflow-y-auto pl-7 py-1'
              : 'max-h-56 overflow-y-auto border-t border-border px-3 py-1'
          }
        >
          {rows.map(row => {
            const { address, taskId, ancestors, role, status, error, title } = row
            const key = address ? getRuntimeTaskReminderKey(address) : undefined
            const open = address && onOpenTask ? () => void onOpenTask(address) : undefined
            const question = interactions?.pending.find(
              pending => pending.task.key === key && canReplyToInteraction(pending)
            )
            const prerequisiteNames = row.prerequisiteTaskIds?.flatMap(id => {
              const name = branchTitles.get(id)
              return name ? [name] : []
            })
            return (
              <li
                key={taskId}
                data-testid={`stand-in-delegated-work-branch-${taskId}`}
                className="py-1"
                style={{ paddingInlineStart: Math.max(0, Math.min(ancestors.length - 1, 3)) * 12 }}
              >
                <div className="flex items-center gap-1">
                  <Button
                    variant="unstyled"
                    type="button"
                    className="flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left enabled:hover:bg-muted disabled:opacity-100"
                    disabled={!open}
                    onClick={open}
                    data-testid="stand-in-delegated-work-open"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block [overflow-wrap:anywhere]">{title}</span>
                      {role && <span className="block text-xs text-text-secondary">{role}</span>}
                    </span>
                    <span className="max-w-[52%] shrink-0 text-right text-xs text-text-secondary">
                      {t(
                        `standIn.delegation.${status === 'cancelled' ? 'branchCancelled' : status === 'failed' ? 'branchFailed' : statusFor(row)}`
                      )}
                    </span>
                    {open && status === 'failed' && (
                      <span className="shrink-0 text-xs underline">
                        {t('standIn.delegation.details')}
                      </span>
                    )}
                    {open && status !== 'failed' && (
                      <ChevronRight
                        className="size-4 shrink-0 text-text-secondary"
                        aria-hidden="true"
                      />
                    )}
                  </Button>
                  {canCancel(row) && (
                    <Button
                      variant="unstyled"
                      type="button"
                      className="shrink-0 rounded-md px-2 py-1 text-xs text-text-secondary hover:bg-muted"
                      aria-label={t('standIn.delegation.cancelNamed', { title })}
                      data-testid="stand-in-delegated-work-cancel-branch"
                      onClick={() => requestCancel(row)}
                    >
                      {t('standIn.delegation.cancelBranch')}
                    </Button>
                  )}
                  {!readOnly && !groupCancelled && status === 'failed' && row.retryAllowed && (
                    <Button
                      variant="unstyled"
                      type="button"
                      className="shrink-0 rounded-md px-2 py-1 text-xs font-medium hover:bg-muted"
                      aria-label={t('standIn.delegation.retryNamed', { title })}
                      data-testid="stand-in-delegated-work-retry"
                      disabled={retryPending !== undefined}
                      onClick={() => void retryBranch(row)}
                    >
                      {t(
                        `standIn.delegation.${retryPending === taskId ? 'retrying' : 'retryBranch'}`
                      )}
                    </Button>
                  )}
                </div>
                {Boolean(prerequisiteNames?.length) &&
                  (status === 'waitingForDependencies' || status === 'blockedByDependency') && (
                    <p className="px-2 text-xs text-text-secondary">
                      {t('standIn.delegation.prerequisites', {
                        tasks: prerequisiteNames?.join(t('standIn.delegation.taskSeparator')),
                      })}
                    </p>
                  )}
                {retryFailed === taskId && (
                  <p role="alert" className="px-2 text-xs text-error">
                    {t('standIn.delegation.retryFailed')}
                  </p>
                )}
                {error && status === 'failed' && (
                  <p className="px-2 text-xs text-text-secondary">{error}</p>
                )}
                {question && actionableStatuses.includes(statusFor(row)) && (
                  <div className="space-y-2 px-2 pb-2">
                    <p className="text-sm">{question.question}</p>
                    {!readOnly &&
                      (replyId === question.id ? (
                        <RuntimeInteractionReply item={question} equalOptions />
                      ) : (
                        <Button
                          variant="unstyled"
                          type="button"
                          className="min-h-8 rounded-md px-2 font-medium hover:bg-muted"
                          data-testid="stand-in-delegated-work-reply"
                          onClick={() => setReplyId(question.id)}
                        >
                          {t('interactions.reply')}
                        </Button>
                      ))}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
        {current.some(canCancel) && (
          <div
            className={
              inSidebar
                ? 'flex justify-end px-2 pb-2'
                : 'flex justify-end border-t border-border p-2'
            }
          >
            <Button
              variant="unstyled"
              type="button"
              className="rounded-md px-2 py-1 text-xs text-text-secondary hover:bg-muted"
              data-testid="stand-in-delegated-work-cancel-all"
              onClick={() => requestCancel()}
            >
              {t('standIn.delegation.cancelAll')}
            </Button>
          </div>
        )}
      </CollapsiblePanel>
      <ConfirmDialog
        open={!readOnly && Boolean(cancellation)}
        title={t(
          cancellation?.branch ? 'standIn.delegation.cancelNamed' : 'standIn.delegation.cancelAll',
          {
            title: cancellation?.branch?.title,
          }
        )}
        description={
          <>
            {t(
              cancellation?.branch
                ? 'standIn.delegation.cancelBranchDescription'
                : 'standIn.delegation.cancelAllDescription'
            )}
            {cancelFailed && (
              <span role="alert" className="mt-2 block text-destructive">
                {t('standIn.delegation.cancelFailed')}
              </span>
            )}
          </>
        }
        cancelLabel={t('standIn.delegation.keepRunning')}
        confirmLabel={t('standIn.delegation.confirmCancel')}
        confirmTestId="stand-in-delegated-work-confirm-cancel"
        dialogTestId="stand-in-delegated-work-cancel-dialog"
        pending={cancelPending}
        destructive
        onClose={() => setCancellation(undefined)}
        onConfirm={() => void confirmCancel()}
      />
    </CollapsibleRoot>
  )
}
