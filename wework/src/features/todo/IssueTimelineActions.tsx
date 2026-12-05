import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useDeadlineExpired } from '@wegent/collaboration/clock'
import { useRef, useState, type ReactNode } from 'react'

const COPY_FEEDBACK_DURATION_MS = 1500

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
  const [copyReceipt, setCopyReceipt] = useState<{
    status: 'copied' | 'failed'
    deadline?: number
  } | null>(null)
  const copiedExpired = useDeadlineExpired(copyReceipt?.deadline)
  const copyState = copiedExpired ? null : (copyReceipt?.status ?? null)
  const copyRequest = useRef(0)
  if (!reply && !copy && !children) return null
  return (
    <div className="task-detail-thread-actions">
      {children}
      {copy ? (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid={`cloud-task-activity-copy-markdown-${rootId}`}
          title={copy.label}
          aria-label={copyState === 'copied' ? copy.copiedLabel : copy.label}
          aria-live="polite"
          onClick={() => {
            const content = copy.getContent()
            if (!content.trim()) return
            const request = ++copyRequest.current
            void copy.copyText(content).then(
              () => {
                if (request === copyRequest.current) {
                  setCopyReceipt({
                    status: 'copied',
                    deadline: Date.now() + COPY_FEEDBACK_DURATION_MS,
                  })
                }
              },
              error => {
                console.error('[Wework] Failed to copy message Markdown', error)
                if (request === copyRequest.current) setCopyReceipt({ status: 'failed' })
              }
            )
          }}
        >
          {copyState === 'copied'
            ? copy.copiedLabel
            : copyState === 'failed'
              ? copy.failedLabel
              : copy.label}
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
