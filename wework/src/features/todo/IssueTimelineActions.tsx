import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useCopyFeedback } from '@wegent/collaboration/useCopyFeedback'
import { Copy } from 'lucide-react'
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
      {copy ? (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid={`cloud-task-activity-copy-markdown-${rootId}`}
          aria-label={copyLabel}
          aria-live="polite"
          onClick={() => {
            void copyFeedback.copy(copy.getContent()).catch(error => {
              console.error('[Wework] Failed to copy message Markdown', error)
            })
          }}
        >
          {copyFeedback.status === 'copied' || copyFeedback.status === 'failed' ? (
            copyLabel
          ) : (
            <Copy className="size-4" aria-hidden="true" />
          )}
        </ControlButton>
      ) : null}
      {children}
    </div>
  )
}
