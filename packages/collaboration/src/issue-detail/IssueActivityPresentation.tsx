import { Bot, type LucideIcon } from 'lucide-react'
import type { HTMLAttributes, ReactNode } from 'react'
import type { CollaborationTranslate } from '../i18n'
import { ComposerSendButton, ComposerSendGroup } from '../composer/ComposerSendButton'
import { activityClassNames as cn } from './activityClassNames'
import { avatarColorIndex, avatarPalette } from './issueEditorSupport'
import { formatIssueTimestamp } from './issueTimestamp'
import { Tooltip } from '../controls/Tooltip'

export function IssueActivityAvatar({
  author,
  agent = false,
  compact = true,
  colorByAuthor = false,
}: {
  author: string
  agent?: boolean
  compact?: boolean
  colorByAuthor?: boolean
}) {
  return (
    <Tooltip label={author ?? ''} onlyWhenTruncated="not-full">
      <span
        role={agent ? 'img' : undefined}
        aria-label={agent ? author : undefined}
        className={cn(
          'flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold leading-none',
          agent && !colorByAuthor
            ? compact
              ? 'bg-text-primary text-background'
              : 'bg-violet-500/10 text-violet-600'
            : `${avatarPalette[avatarColorIndex(author) % avatarPalette.length]} text-white`
        )}
      >
        {agent ? <Bot className="h-4 w-4" /> : author.slice(0, 1).toUpperCase()}
      </span>
    </Tooltip>
  )
}

/** Data and execution actions belong to hosts; activity chrome is shared. */
export function IssueActivityCard(props: HTMLAttributes<HTMLElement>) {
  return <article {...props} className="task-detail-comment-card" />
}

export function IssueHistoryTimestamp({ at, className }: { at: string; className?: string }) {
  const timestamp = formatIssueTimestamp(at)
  const spaceIndex = timestamp.indexOf(' ')
  const datePart = spaceIndex >= 0 ? timestamp.slice(0, spaceIndex) : timestamp
  const timePart = spaceIndex >= 0 ? timestamp.slice(spaceIndex + 1) : ''
  return (
    <Tooltip label={timestamp ?? ''} onlyWhenTruncated="not-full">
      <time dateTime={at} aria-label={timestamp} className={className}>
        <span className="issue-history-time-full">
          <span className="issue-history-date-part">{datePart}</span>
          {timePart ? (
            <>
              <span className="issue-history-date-space"> </span>
              <span className="issue-history-clock-part">{timePart}</span>
            </>
          ) : null}
        </span>
        <span className="issue-history-date-short" aria-hidden="true">
          {datePart}
        </span>
      </time>
    </Tooltip>
  )
}

export function IssueCreatedActivity({
  author,
  createdAt,
  translate,
  dateGroup,
}: {
  author: string
  createdAt: string
  translate: CollaborationTranslate
  dateGroup?: 'same' | 'new'
}) {
  return (
    <div
      data-testid="cloud-task-status-created"
      data-history-same-day={dateGroup === 'same' ? 'true' : undefined}
      data-history-new-day={dateGroup === 'new' ? 'true' : undefined}
      className="task-detail-timeline-system-event"
    >
      <span className="task-detail-timeline-marker" aria-hidden="true" />
      <div className="task-detail-timeline-system-content text-xs text-text-primary">
        <span className="font-medium">{author}</span> {translate('activity.issue_created')}
        <IssueHistoryTimestamp at={createdAt} className="ml-2 text-text-secondary" />
      </div>
    </div>
  )
}

export function IssueActivityMessage({
  author,
  createdAt,
  agent = false,
  avatar,
  metadata,
  trailing,
  headerActions,
  hideTime = false,
  children,
  ...attributes
}: HTMLAttributes<HTMLElement> & {
  author: string
  createdAt: string
  agent?: boolean
  avatar?: ReactNode
  metadata?: ReactNode
  trailing?: ReactNode
  headerActions?: ReactNode
  hideTime?: boolean
}) {
  return (
    <article {...attributes} className="task-detail-thread-message">
      <header className="task-detail-thread-message-header">
        {avatar ?? <IssueActivityAvatar author={author} agent={agent} />}
        <span className="task-detail-thread-message-identity">
          <span className="task-detail-thread-message-author">{author}</span>
          {metadata ? (
            <span className="task-detail-thread-message-metadata">{metadata}</span>
          ) : null}
        </span>
        {trailing || !hideTime ? (
          <span className="task-detail-thread-message-aside">
            {trailing}
            {hideTime ? null : (
              <time className="task-detail-thread-message-time" dateTime={createdAt}>
                {formatIssueTimestamp(createdAt)}
              </time>
            )}
          </span>
        ) : null}
        {headerActions}
      </header>
      <div className="task-detail-thread-message-body">{children}</div>
    </article>
  )
}

export function IssueCommentComposer({
  input,
  before,
  after,
  suggestion,
  actions,
  canSend,
  onSubmit,
  sendLabel,
  sendTestId,
  sendIcon,
  sendModeSelected,
  pendingActions,
  sendActions,
  workflow = false,
  ...attributes
}: Omit<HTMLAttributes<HTMLFormElement>, 'onSubmit'> & {
  input: ReactNode
  before?: ReactNode
  after?: ReactNode
  suggestion?: ReactNode
  actions?: ReactNode
  canSend: boolean
  onSubmit: () => void
  sendLabel: string
  sendTestId: string
  sendIcon?: LucideIcon
  sendModeSelected?: boolean
  pendingActions?: ReactNode
  sendActions?: ReactNode
  workflow?: boolean
}) {
  return (
    <form
      {...attributes}
      className="task-detail-new-comment"
      data-workflow={workflow || undefined}
      onSubmit={event => {
        event.preventDefault()
        if (canSend) onSubmit()
      }}
    >
      <div className="task-detail-comment-body">
        {before}
        {input}
        <div className="flex flex-wrap items-end gap-1">
          {suggestion}
          <div className="task-detail-new-comment-actions min-w-0 flex-auto">
            {actions}
            {pendingActions}
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {sendActions ? (
                <ComposerSendGroup disabled={!canSend} selected={sendModeSelected}>
                  <ComposerSendButton
                    label={sendLabel}
                    testId={sendTestId}
                    disabled={!canSend}
                    icon={sendIcon}
                    split
                  />
                  {sendActions}
                </ComposerSendGroup>
              ) : (
                <ComposerSendButton
                  label={sendLabel}
                  testId={sendTestId}
                  disabled={!canSend}
                  icon={sendIcon}
                />
              )}
            </div>
          </div>
        </div>
      </div>
      {after}
    </form>
  )
}
