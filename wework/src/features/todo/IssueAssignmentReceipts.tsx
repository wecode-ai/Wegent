import type { IssueAssignmentReceipt } from '@/api/deliveries'
import { Tooltip } from '@/components/ui/tooltip'
import { getRuntimeConfig } from '@/config/runtime'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import { StandInIcon } from '@wegent/collaboration'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Check, CircleAlert, CircleDashed, CircleHelp, Clock3, Wrench } from 'lucide-react'
import { memo, useCallback, useMemo, useSyncExternalStore } from 'react'
import type {
  IssueAssignmentReceiptObservation,
  IssueAssignmentReceiptState,
  ReceiptApi,
} from './issueAssignmentReceiptObservation'
import { createIssueAssignmentReceiptObservation } from './issueAssignmentReceiptObservation'
import { sameIssueAssignment } from './issueAssignmentReceiptScope'
export type { IssueAssignmentReceiptState } from './issueAssignmentReceiptObservation'

const EMPTY_RECEIPTS: IssueAssignmentReceipt[] = []

export function IssueAssignmentReceipts({
  api,
  issueId,
  version,
  assignmentRevision,
  currentUserId,
  assigneeUserId,
  observation,
}: {
  api: ReceiptApi
  issueId: string
  version: number
  assignmentRevision?: string
  currentUserId?: string | number
  assigneeUserId?: number | null
  observation?: IssueAssignmentReceiptObservation
}) {
  const model = useMemo(
    () => observation ?? createIssueAssignmentReceiptObservation(api),
    [api, observation]
  )
  const state = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getServerSnapshot)
  const scopedState = sameIssueAssignment(
    state,
    issueId,
    version,
    assigneeUserId,
    assignmentRevision
  )
    ? state
    : null
  const attach = useCallback(
    (anchor: HTMLSpanElement | null) => {
      if (!anchor) return
      return model.attach(anchor, {
        issueId,
        version,
        assignmentRevision,
        currentUserId,
        assigneeUserId,
      })
    },
    [model, issueId, version, assignmentRevision, currentUserId, assigneeUserId]
  )

  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 text-xs text-text-muted"
      ref={attach}
      data-testid="issue-assignment-receipts"
      aria-live="polite"
    >
      <IssueAssignmentReceiptStatus
        rows={scopedState?.rows ?? EMPTY_RECEIPTS}
        error={scopedState?.error ?? false}
        assigneeUserId={assigneeUserId}
        currentUserId={currentUserId}
      />
    </span>
  )
}

export const IssueAssignmentReceiptStatus = memo(function IssueAssignmentReceiptStatus({
  rows,
  error,
  assigneeUserId,
  currentUserId,
}: Pick<IssueAssignmentReceiptState, 'rows' | 'error' | 'assigneeUserId'> & {
  currentUserId?: string | number
}) {
  const { t } = useTranslation('common')
  return (
    <>
      {assigneeUserId != null &&
        (error ? (
          <ReceiptIcon label={t('todo.assignment_receipt_sync_failed')} icon={CircleAlert} />
        ) : (
          rows
            .filter(
              row => assigneeUserId != null && String(row.target_id) === String(assigneeUserId)
            )
            .map(row => {
              const showDispatch =
                Boolean(row.dispatch_receipt) &&
                getRuntimeConfig().featureFlags?.['collab.humanAssignmentReceipts.v1'] !== false
              const hasPrimaryBadge = Boolean(
                row.human_read_at || (!row.stand_in_received_at && row.receipt_tracking)
              )
              const dispatchLabel =
                showDispatch && row.dispatch_receipt
                  ? dispatchDescription(row.dispatch_receipt, t)
                  : null
              const extraDetails = [
                row.stand_in_received_at
                  ? `${t('todo.assignment_stand_in_received')} · ${new Date(row.stand_in_received_at).toLocaleString()}`
                  : null,
                dispatchLabel,
              ].filter((part): part is string => Boolean(part))
              return (
                <span
                  key={row.id}
                  data-testid={`issue-assignment-receipt-${row.id}`}
                  className="inline-flex items-center gap-1"
                >
                  {showDispatch && row.dispatch_receipt ? (
                    <DispatchReceipt
                      receipt={row.dispatch_receipt}
                      canRepair={String(currentUserId) === String(row.dispatch_receipt.ownerUserId)}
                      secondaryInChip={hasPrimaryBadge}
                    />
                  ) : null}
                  {row.human_read_at ? (
                    <ReceiptIcon
                      label={t('todo.assignment_human_read')}
                      badge={t('todo.assignment_read_short')}
                      value={row.human_read_at}
                      extraDetails={extraDetails}
                      figure="human"
                      checked
                    />
                  ) : null}
                  {row.stand_in_received_at ? (
                    <ReceiptIcon
                      label={t('todo.assignment_stand_in_received')}
                      value={row.stand_in_received_at}
                      figure="stand-in"
                      secondaryInChip={hasPrimaryBadge}
                      checked
                    />
                  ) : null}
                  {!row.human_read_at && !row.stand_in_received_at ? (
                    <ReceiptIcon
                      label={t(
                        row.receipt_tracking
                          ? 'todo.assignment_unread'
                          : 'todo.assignment_receipt_unknown'
                      )}
                      badge={row.receipt_tracking ? t('todo.assignment_unread') : undefined}
                      extraDetails={row.receipt_tracking ? extraDetails : undefined}
                      icon={row.receipt_tracking ? CircleDashed : CircleHelp}
                    />
                  ) : null}
                </span>
              )
            })
        ))}
    </>
  )
})

function dispatchDescription(
  receipt: NonNullable<IssueAssignmentReceipt['dispatch_receipt']>,
  t: (key: string) => string
) {
  if (receipt.reasonCode === 'tag_mismatch') return t('todo.dispatch.tag_mismatch')
  const label = t(`todo.dispatch.${receipt.state}`)
  if (receipt.state === 'queued' && receipt.reasonCode === 'stand_in_busy') {
    return `${label} · ${t('todo.dispatch.previous_turn')}`
  }
  if (receipt.state !== 'failed') return label
  const reason = receipt.failureCode ?? receipt.reasonCode
  switch (reason) {
    case 'workspace_unavailable':
    case 'workspace_not_git':
    case 'execution_rejected':
    case 'runtime_failed':
      return `${label} · ${t(`todo.dispatch.${reason}`)}`
    default:
      return label
  }
}

function DispatchReceipt({
  receipt,
  canRepair,
  secondaryInChip = false,
}: {
  receipt: NonNullable<IssueAssignmentReceipt['dispatch_receipt']>
  canRepair: boolean
  secondaryInChip?: boolean
}) {
  const { t } = useTranslation('common')
  const repair = receipt.state === 'blocked_policy' || receipt.state === 'waiting_device'
  const label = dispatchDescription(receipt, t)
  const icon = repair ? CircleAlert : receipt.state === 'waiting_user' ? Clock3 : CircleDashed
  return (
    <span
      data-testid="issue-assignment-dispatch"
      className={
        secondaryInChip && !repair && receipt.state !== 'failed'
          ? 'issue-assignment-receipt-secondary inline-flex shrink-0 items-center gap-1'
          : 'inline-flex shrink-0 items-center gap-1'
      }
    >
      <ReceiptIcon icon={icon} label={label} value={receipt.updatedAt} />
      {repair && canRepair && (
        <Button
          variant="unstyled"
          type="button"
          data-testid="issue-assignment-dispatch-repair"
          aria-label={t('todo.dispatch.repair')}
          className="inline-grid h-5 w-5 shrink-0 place-items-center rounded hover:bg-muted"
          onClick={() => navigateTo('/stand-in?profileId=@primary')}
        >
          <Wrench className="h-4 w-4" aria-hidden="true" />
        </Button>
      )}
    </span>
  )
}

const ReceiptIcon = memo(function ReceiptIcon({
  label,
  badge,
  value,
  extraDetails,
  icon: Icon,
  checked = false,
  figure,
  secondaryInChip = false,
}: {
  label: string
  badge?: string
  value?: string
  extraDetails?: string[]
  icon?: typeof Check
  figure?: 'human' | 'stand-in'
  checked?: boolean
  secondaryInChip?: boolean
}) {
  const date = value ? new Date(value) : null
  const baseDescription = date ? `${label} · ${date.toLocaleString()}` : label
  const description = extraDetails?.length
    ? [baseDescription, ...extraDetails].join(' · ')
    : baseDescription
  return (
    <Tooltip label={description}>
      <span
        className={
          secondaryInChip
            ? 'issue-assignment-receipt-secondary inline-flex shrink-0 items-center'
            : 'inline-flex shrink-0 items-center'
        }
      >
        <span
          className={
            badge ? 'issue-assignment-receipt-icon relative inline-flex' : 'relative inline-flex'
          }
        >
          {figure ? (
            <StandInIcon figure={figure} className="h-4 w-4 text-text-primary" />
          ) : Icon ? (
            <Icon className="h-4 w-4" aria-hidden="true" />
          ) : null}
          {checked ? (
            <Check
              className="absolute -bottom-1 -right-1 h-2.5 w-2.5 rounded-full bg-background"
              aria-hidden="true"
            />
          ) : null}
        </span>
        {badge ? (
          <span className="issue-assignment-receipt-badge" aria-hidden="true">
            {badge}
          </span>
        ) : null}
        <span className="sr-only">
          {label}
          {date ? (
            <time
              dateTime={value}
            >{` · ${date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}</time>
          ) : null}
        </span>
      </span>
    </Tooltip>
  )
})
