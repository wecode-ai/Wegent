import { ChevronRight } from 'lucide-react'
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
