import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useCopyFeedback } from '@wegent/collaboration/useCopyFeedback'
import type { ReactNode } from 'react'

interface IssueTimelineActionsProps {
  rootId: string
  reply?: {
    label: string
    active: boolean
    onClick: () => void
  }
  copy?: {
    label: string
    copiedLabel: string
    failedLabel: string
    getContent(): string
    copyText(text: string): Promise<unknown>
  }
  children?: ReactNode
}

export function IssueTimelineActions({ rootId, reply, copy, children }: IssueTimelineActionsProps) {
  const copyFeedback = useCopyFeedback(copy?.copyText ?? (() => Promise.resolve()))
  if (!reply && !copy && !children) return null
  const copyLabel =
    copyFeedback.status === 'copied'
      ? copy?.copiedLabel
      : copyFeedback.status === 'failed'
        ? copy?.failedLabel
        : copy?.label
  return (
    <div className="task-detail-thread-actions">
      {children}
      {copy ? (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid={`cloud-task-activity-copy-markdown-${rootId}`}
          title={copyLabel}
          aria-label={copyLabel}
          aria-live="polite"
          onClick={() => {
            void copyFeedback.copy(copy.getContent()).catch(error => {
              console.error('[Wework] Failed to copy message Markdown', error)
            })
          }}
        >
          {copyLabel}
        </ControlButton>
      ) : null}
      {reply ? (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid={`cloud-task-activity-reply-toggle-${rootId}`}
          aria-expanded={reply.active}
          aria-controls="issue-reply-composer"
          onClick={reply.onClick}
        >
          {reply.label}
        </ControlButton>
      ) : null}
    </div>
  )
}
