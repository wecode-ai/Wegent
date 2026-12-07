import { useRuntimeInteractions } from '@/features/notifications/RuntimeInteractionsContext'
import type { RuntimeInteraction } from '@/features/notifications/runtimeInteractions'
import { useTranslation } from '@/hooks/useTranslation'
import type { SharedIssueDetailTaskBinding } from '@wegent/collaboration'

export function IssueTaskApprovalSummary({
  task,
  project,
}: {
  task: SharedIssueDetailTaskBinding
  project?: RuntimeInteraction['project']
}) {
  const { t } = useTranslation('common')
  const command = useRuntimeInteractions()?.commandApprovalSummary?.(
    { deviceId: task.device_id, taskId: task.task_id },
    project
  )
  return command ? (
    <span title={command}>
      {t('todo.issue_approval_run_command')} <code>{command}</code>
    </span>
  ) : (
    task.task_title
  )
}
