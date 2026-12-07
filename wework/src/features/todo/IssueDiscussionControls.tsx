import { History } from 'lucide-react'
import { useState, type ComponentProps } from 'react'
import {
  IssueActivityTimelineRows,
  type CollaborationTranslate,
  type IssueActivity,
} from '@wegent/collaboration'
import { SelectField } from '@wegent/collaboration/controls/SelectField'
import { SegmentedControl } from '@wegent/collaboration/controls/SegmentedControl'
import { Button } from '@wegent/collaboration/markdown/Button'
import type { DiscussionFilter } from './issueDiscussion'

export function IssueDiscussionControls({
  authors,
  author,
  filter,
  mentionCount,
  onAuthorChange,
  onFilterChange,
  translate: t,
}: {
  authors: ReadonlyMap<string, string>
  author: string
  filter: DiscussionFilter
  mentionCount: number
  onAuthorChange: (value: string) => void
  onFilterChange: (value: DiscussionFilter) => void
  translate: CollaborationTranslate
}) {
  return (
    <div className="task-detail-discussion-controls">
      {authors.size > 1 ? (
        <SelectField
          testId="issue-discussion-author"
          appearance="plain"
          density="dense"
          accessibleLabel={t('activity.issue_discussion_by_author')}
          value={author}
          options={[
            { value: 'all', label: t('activity.issue_discussion_by_author') },
            ...Array.from(authors, ([value, label]) => ({ value, label })),
          ]}
          onChange={onAuthorChange}
        />
      ) : null}
      <SegmentedControl<DiscussionFilter>
        label={t('activity.issue_discussion_filter')}
        className="task-detail-discussion-filter"
        value={filter}
        onChange={onFilterChange}
        options={[
          {
            value: 'all',
            label: t('activity.issue_discussion_all'),
            testId: 'issue-discussion-all',
          },
          {
            value: 'mentions',
            label: mentionCount
              ? `${t('activity.issue_discussion_mentions')} ${mentionCount}`
              : t('activity.issue_discussion_mentions'),
            testId: 'issue-discussion-mentions',
          },
          {
            value: 'unread',
            label: t('activity.issue_discussion_unread'),
            testId: 'issue-discussion-unread',
          },
        ]}
      />
    </div>
  )
}

export function IssueDiscussionHistory({
  history,
  ...timeline
}: Pick<
  ComponentProps<typeof IssueActivityTimelineRows>,
  'creator' | 'memberName' | 'translate' | 'renderAssignmentDetails'
> & {
  history: readonly Exclude<IssueActivity, { kind: 'comment' }>[]
}) {
  const [statusOnly, setStatusOnly] = useState(false)
  const [expanded, setExpanded] = useState(false)
  if (!history.length) return null
  const t = timeline.translate
  const rows = statusOnly ? history.filter(event => event.kind === 'status') : history
  const visible = expanded ? rows : rows.slice(-4)
  return (
    <section className="task-detail-discussion-history" data-testid="issue-discussion-history">
      <header>
        <h3>
          {t('activity.issue_history')} <span>{rows.length}</span>
        </h3>
        <Button
          type="button"
          variant="unstyled"
          data-testid="issue-history-status-only"
          aria-pressed={statusOnly}
          onClick={() => setStatusOnly(value => !value)}
        >
          <History aria-hidden="true" size={13} />
          {t('activity.issue_history_status_only')}
        </Button>
      </header>
      <IssueActivityTimelineRows
        {...timeline}
        compactHistory
        rows={[...visible].reverse().map(activity => ({ kind: 'activity', activity }))}
        expandLabel={() => ''}
        onExpand={() => {}}
        renderComment={() => null}
      />
      {rows.length > 4 ? (
        <Button
          type="button"
          variant="unstyled"
          data-testid="issue-history-expand"
          aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}
        >
          {expanded
            ? t('todo.collapse')
            : t('activity.issue_history_show_all', undefined, { count: rows.length })}
        </Button>
      ) : null}
      {rows.length === 0 ? <p>{t('activity.issue_history_empty')}</p> : null}
    </section>
  )
}
