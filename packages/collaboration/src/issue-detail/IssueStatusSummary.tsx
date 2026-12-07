import {
  Circle,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleEllipsis,
  Contrast,
} from 'lucide-react'
import { useClock } from '../clock'
import type { CollaborationTranslate } from '../i18n'
import type { CollaborationIssue } from '../types'
import { isExecutionTerminal } from './executionStatus'
import { compareIssueTimestamps, issueExecutionElapsedMinutes } from './issueTimestamp'

const statusIcons = {
  inbox: CircleDashed,
  pending: Circle,
  in_progress: Contrast,
  in_review: CircleEllipsis,
  completed: CircleCheck,
}

export function IssueStatusIcon({ status, size = 15 }: { status: string; size?: number }) {
  const Icon = statusIcons[status as keyof typeof statusIcons] ?? CircleDot
  return (
    <Icon className="task-detail-status-icon" data-status={status} size={size} aria-hidden="true" />
  )
}

export function IssueStatusSummary({
  status,
  label,
  execution,
  history,
  translate: t,
}: {
  status: string
  label: string
  execution: CollaborationIssue['ai_state']
  history?: CollaborationIssue['status_history']
  translate: CollaborationTranslate
}) {
  const enteredAt =
    status === 'in_progress'
      ? history?.reduce<string | undefined>(
          (latest, event) =>
            event.to_status === status &&
            event.from_status !== status &&
            (!latest || compareIssueTimestamps(event.at, latest) > 0)
              ? event.at
              : latest,
          undefined
        )
      : undefined
  const active = Boolean(
    enteredAt ||
    (execution?.started_at && !execution.completed_at && !isExecutionTerminal(execution.status))
  )
  const now = useClock(active, { resolutionMs: 60_000 })
  const minutes = issueExecutionElapsedMinutes(
    enteredAt ? { started_at: enteredAt } : execution,
    now
  )
  const duration =
    minutes === null
      ? null
      : minutes < 60
        ? t('todo.elapsed_minutes', undefined, { count: minutes })
        : minutes < 1440
          ? t('todo.elapsed_hours', undefined, { count: Math.floor(minutes / 60) })
          : t('todo.elapsed_days', undefined, { count: Math.floor(minutes / 1440) })

  return (
    <span className="task-detail-status-content">
      <IssueStatusIcon status={status} />
      <span className="truncate">{label}</span>
      {duration ? (
        <span className="task-detail-status-elapsed" data-testid="cloud-todo-execution-duration">
          {t('todo.issue_status_elapsed', '已 {{duration}}', { duration })}
        </span>
      ) : null}
    </span>
  )
}
