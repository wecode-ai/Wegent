import type { CollaborationTranslate } from '../i18n'
import { CopyWebLink } from '../WebLinkActions'
import { ChevronRight, ExternalLink, Hash } from 'lucide-react'
import { Button as ControlButton } from '../markdown/Button'
import type { ExecutionTaskSummary } from './IssueChatMessage'

export function IssueTaskLink({
  messageId,
  taskSummary,
}: {
  messageId: string
  taskSummary: ExecutionTaskSummary
}) {
  return (
    <>
      {taskSummary.onOpen ? (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid={`cloud-task-activity-open-task-${messageId}`}
          onClick={taskSummary.onOpen}
          className="task-detail-ai-run-open-task"
        >
          <span data-testid={`cloud-task-activity-task-title-${messageId}`}>
            {taskSummary.title}
          </span>
          <ChevronRight className="h-3.5 w-3.5" />
        </ControlButton>
      ) : (
        <span data-testid={`cloud-task-activity-task-title-${messageId}`}>{taskSummary.title}</span>
      )}
      {taskSummary.stageName ? <span>{taskSummary.stageName}</span> : null}
    </>
  )
}

export function IssueBackendTaskLink({
  messageId,
  backendExecution,
  onOpen,
  translate: t,
}: {
  messageId: string
  backendExecution: { taskId: string; executionUrl: string }
  onOpen(): void
  translate: CollaborationTranslate
}) {
  return (
    <div
      data-testid={`cloud-task-activity-backend-task-${messageId}`}
      className="mt-2 flex min-w-0 items-center justify-between gap-3 rounded-lg bg-muted px-2.5 py-2 text-xs"
    >
      <span className="inline-flex min-w-0 items-center gap-1.5 text-text-secondary">
        <Hash className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">
          {t('activity.task_activity_backend_task', undefined, {
            id: backendExecution.taskId,
          })}
        </span>
      </span>
      <CopyWebLink
        url={backendExecution.executionUrl}
        testId={`task-copy-web-link-${messageId}`}
        translate={t}
      />
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid={`cloud-task-activity-open-backend-task-${messageId}`}
        onClick={onOpen}
        className="inline-flex shrink-0 items-center gap-1 text-blue-600 hover:underline"
      >
        <ExternalLink className="h-3.5 w-3.5" />
        {t('activity.task_activity_open_in_task_page')}
      </ControlButton>
    </div>
  )
}
