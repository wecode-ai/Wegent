import { RequestUserInputCard } from '@/components/chat/RequestUserInputCard'
import { useRuntimeInteractions } from '@/features/notifications/RuntimeInteractionsContext'
import type { RuntimeInteraction } from '@/features/notifications/runtimeInteractions'
import { WorkbenchPaneContext } from '@/features/workbench/workbenchContexts'
import { useTranslation } from '@/hooks/useTranslation'
import {
  requestUserInputPayloadKey,
  requestUserInputResponseKey,
  requestUserInputResponseText,
} from '@wegent/chat-core/runtime-user-input'
import type { SharedIssueDetailTaskBinding } from '@wegent/collaboration'
import { Popover, PopoverContent, PopoverTrigger } from '@wegent/collaboration/controls/Popover'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useContext, useRef, useState } from 'react'
import { Tooltip } from '@/components/ui/tooltip'

interface ApprovalProps {
  task: SharedIssueDetailTaskBinding
  project?: RuntimeInteraction['project']
}

function taskAddress(task: SharedIssueDetailTaskBinding) {
  return { deviceId: task.device_id, taskId: task.task_id }
}

const approvalButton = 'desktop-issue-open-conversation desktop-issue-primary-action'

export function IssueTaskApprovalSummary({ task, project }: ApprovalProps) {
  const { t } = useTranslation('common')
  const command = useRuntimeInteractions()?.pendingCommandApproval?.(taskAddress(task), project)
    ?.payload.command
  return command ? (
    <Tooltip label={command ?? ''} onlyWhenTruncated="not-full">
      <span>
        {t('todo.issue_approval_run_command')} <code>{command}</code>
      </span>
    </Tooltip>
  ) : (
    task.task_title
  )
}

export function IssueTaskApprovalAction({
  task,
  project,
  openTask,
}: ApprovalProps & { openTask?: () => void }) {
  const { t } = useTranslation('common')
  const interactions = useRuntimeInteractions()
  const pane = useContext(WorkbenchPaneContext)
  const [openApprovalId, setOpenApprovalId] = useState<string | null>(null)
  const [state, setState] = useState<{
    id: string
    pending?: boolean
    accepted?: boolean
    error?: string
  }>()
  const inFlight = useRef<string | null>(null)
  const address = taskAddress(task)
  const approval = interactions?.pendingCommandApproval?.(address, project)

  if (!approval || !pane || !interactions || !requestUserInputPayloadKey(approval.payload)) {
    return openTask ? (
      <Button
        variant="unstyled"
        type="button"
        className={approvalButton}
        data-testid="issue-work-summary-review-approval"
        onClick={openTask}
      >
        {t('todo.issue_approval_open_task')}
      </Button>
    ) : null
  }

  const current = state?.id === approval.id ? state : undefined
  return (
    <Popover
      open={openApprovalId === approval.id}
      onOpenChange={open => setOpenApprovalId(open ? approval.id : null)}
    >
      <PopoverTrigger
        className={approvalButton}
        data-testid="issue-work-summary-review-approval"
        disabled={current?.accepted}
      >
        {t('todo.issue_approval_confirm')}
      </PopoverTrigger>
      <PopoverContent
        aria-label={t('todo.issue_approval_confirm')}
        className="w-96 max-w-[calc(100vw-24px)]"
        data-testid="issue-work-summary-approval-card"
      >
        <RequestUserInputCard
          key={approval.id}
          compact
          payload={approval.payload}
          source={approval.task.address}
          disabled={current?.pending || current?.accepted}
          error={current?.error}
          onSubmit={async response => {
            const live = interactions.pendingCommandApproval?.(address, project)
            if (
              !live ||
              live.id !== approval.id ||
              inFlight.current ||
              current?.accepted ||
              requestUserInputResponseKey(response) !== requestUserInputPayloadKey(live.payload)
            )
              return false
            inFlight.current = live.id
            setState({ id: live.id, pending: true })
            const fallback = t('interactions.failed')
            let error = fallback
            try {
              // Command approvals settle the owning runtime request with its structured response.
              const accepted = await pane.sendRuntimePaneMessage(
                {
                  address: live.task.address,
                  message: requestUserInputResponseText(response),
                  requestUserInputResponse: response,
                },
                { onError: text => (error = text) }
              )
              setState({ id: live.id, accepted, error: accepted ? undefined : error })
              if (accepted)
                setOpenApprovalId(currentId => (currentId === live.id ? null : currentId))
              return accepted
            } catch {
              setState({ id: live.id, error: fallback })
              return false
            } finally {
              inFlight.current = null
            }
          }}
        />
      </PopoverContent>
    </Popover>
  )
}
