import { History } from 'lucide-react'
import { useId, useState, type ComponentProps, type Ref } from 'react'
import { IssueActivityTimelineRows, type IssueActivity } from '@wegent/collaboration'
import { Button } from '@wegent/collaboration/markdown/Button'

type TimelineProps = ComponentProps<typeof IssueActivityTimelineRows>

export function IssueHistorySection({
  entries,
  readRef,
  translate: t,
  ...rowProps
}: Pick<TimelineProps, 'creator' | 'memberName' | 'renderAssignmentDetails' | 'translate'> & {
  entries: readonly IssueActivity[]
  readRef?: Ref<HTMLElement>
}) {
  const rowsId = useId()
  const [onlyStatus, setOnlyStatus] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const history = onlyStatus ? entries.filter(entry => entry.kind === 'status') : entries
  if (!entries.length) return null

  return (
    <section className="desktop-issue-history" data-testid="issue-history">
      <header ref={readRef} className="desktop-issue-section-heading">
        <h2>
          {t('activity.issue_history')} {history.length}
        </h2>
        <Button
          variant="unstyled"
          type="button"
          data-testid="issue-history-status-filter"
          aria-pressed={onlyStatus}
          onClick={() => setOnlyStatus(current => !current)}
        >
          <History size={14} aria-hidden="true" />
          {t('activity.issue_history_status')}
        </Button>
      </header>
      <div id={rowsId}>
        <IssueActivityTimelineRows
          {...rowProps}
          translate={t}
          groupHistoryByDate
          rows={(expanded || onlyStatus ? history : history.slice(0, 4)).map(activity => ({
            kind: 'activity',
            activity,
          }))}
          expandLabel={() => ''}
          onExpand={() => setExpanded(true)}
          renderComment={() => null}
        />
      </div>
      {!onlyStatus && history.length > 4 ? (
        <Button
          variant="unstyled"
          type="button"
          className="-ml-2 min-h-8 rounded-md px-2 text-xs hover:bg-muted max-md:min-h-11"
          data-testid="issue-history-toggle"
          aria-controls={rowsId}
          aria-expanded={expanded}
          onClick={() => setExpanded(current => !current)}
        >
          {expanded
            ? t('todo.collapse')
            : t('activity.issue_history_view_all', undefined, { count: history.length })}
        </Button>
      ) : null}
    </section>
  )
}
