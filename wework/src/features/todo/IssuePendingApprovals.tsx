import { CircleAlert } from 'lucide-react'
import { useContext } from 'react'
import { createPortal } from 'react-dom'
import { IssueDetailApprovalContext, type CollaborationTranslate } from '@wegent/collaboration'
import { Button } from '@wegent/collaboration/markdown/Button'
import { requestUserInputApprovalDescription } from '@wegent/chat-core/runtime-user-input'
import { useRuntimeInteractions } from '@/features/notifications/RuntimeInteractionsContext'

export function IssuePendingApprovals({
  issueId,
  projectId,
  store,
  translate: t,
}: {
  issueId: string
  projectId: string
  store: 'local' | 'backend'
  translate: CollaborationTranslate
}) {
  const target = useContext(IssueDetailApprovalContext)
  const interactions = useRuntimeInteractions()
  if (!target || !interactions) return null
  const pending = interactions.pending.filter(item => {
    if (
      item.cached ||
      item.answered ||
      item.project?.issueId !== issueId ||
      String(item.project.projectId) !== projectId ||
      item.project.store !== store
    )
      return false
    const payload = item.payload
    return Boolean(
      payload.approvalKind ||
      payload.approval_kind ||
      payload.interactionKind === 'approval' ||
      payload.interaction_kind === 'approval'
    )
  })
  const first = pending[0]
  if (!first) return null
  const { detail } = requestUserInputApprovalDescription(first.payload)
  return createPortal(
    <div className="task-detail-approval-row" data-testid="issue-pending-runtime-approvals">
      <span className="task-detail-approval-icon">
        <CircleAlert size={14} aria-hidden="true" />
      </span>
      <span className="task-detail-approval-copy">
        <strong>
          {t('activity.issue_pending_approvals', undefined, { count: pending.length })}
        </strong>
        {detail ? (
          <code className="min-w-0 truncate" title={detail}>
            {detail}
          </code>
        ) : null}
      </span>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        data-testid="issue-view-runtime-approval"
        onClick={() => interactions.open(first.id)}
      >
        {t('common.view', '查看')}
      </Button>
    </div>,
    target
  )
}
