import { ChevronRight, Link2, ListTodo, Package } from 'lucide-react'
import { Button as ControlButton } from '../markdown/Button'
import type { IssueDetailViewModel } from './IssueDetailMainView'

export function IssueDetailWorkSummary({
  model,
  sectionIds,
}: {
  model: IssueDetailViewModel
  sectionIds: { children: string; tasks: string; deliveries: string }
}) {
  const { props, childItems, executionTaskCount, deliveries, t } = model
  const children = props.onOpenRelatedIssue
    ? childItems.filter(issue => issue.can_view_detail !== false)
    : []
  const completed = children.filter(issue => issue.status === 'completed').length
  const sections = [
    {
      key: 'children',
      target: sectionIds.children,
      Icon: ListTodo,
      label: t('todo.parent_board_children', '子事项'),
      count: children.length,
      detail: [completed, children.length].join('/'),
      progressLabel: t('todo.parent_board_progress', undefined, {
        completed,
        total: children.length,
      }),
    },
    {
      key: 'tasks',
      target: sectionIds.tasks,
      Icon: Link2,
      label: props.showCurrentTaskOnly ? t('todo.current_running_task') : t('todo.linked_tasks'),
      count: executionTaskCount,
      detail: executionTaskCount,
    },
    {
      key: 'deliveries',
      target: sectionIds.deliveries,
      Icon: Package,
      label: t('todo.deliveries'),
      count: deliveries.length,
      detail: deliveries.length,
    },
  ].filter(section => section.count > 0)

  if (sections.length === 0) return null
  return (
    <nav
      aria-label={t('todo.issue_work_summary')}
      className="task-detail-work-summary"
      data-testid="issue-work-summary"
    >
      {sections.map(({ key, target, Icon, label, detail, progressLabel }) => (
        <ControlButton
          key={key}
          variant="unstyled"
          type="button"
          aria-label={progressLabel ? [label, progressLabel].join(' ') : undefined}
          className="task-detail-work-summary-link"
          data-testid={`issue-work-summary-${key}`}
          onClick={event => {
            const section = event.currentTarget.ownerDocument.getElementById(target)
            section?.focus({ preventScroll: true })
            section?.scrollIntoView({ block: 'start', inline: 'nearest' })
          }}
        >
          <Icon aria-hidden="true" size={15} />
          <span>{label}</span>
          <span className="task-detail-work-summary-count">{detail}</span>
          <ChevronRight aria-hidden="true" size={13} />
        </ControlButton>
      ))}
    </nav>
  )
}
