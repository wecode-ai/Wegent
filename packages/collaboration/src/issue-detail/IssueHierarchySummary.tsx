import { Check, ChevronDown, ChevronRight, GitBranch, Plus } from 'lucide-react'
import { useState } from 'react'
import { ProgressBar } from '../controls/ProgressBar'
import type { CollaborationTranslate } from '../i18n'
import { Button as ControlButton } from '../markdown/Button'
import type { CollaborationIssue } from '../types'

export function IssueHierarchySummary({
  item,
  sectionId,
  allItems,
  onOpen,
  onAddChild,
  translate: t,
}: {
  item: CollaborationIssue
  sectionId?: string
  allItems: readonly CollaborationIssue[]
  onOpen(item: CollaborationIssue): void
  onAddChild?: () => void
  translate: CollaborationTranslate
}) {
  const [expanded, setExpanded] = useState(true)
  const related = allItems.filter(
    candidate =>
      candidate.can_view_detail !== false && candidate.cloud_project_id === item.cloud_project_id
  )
  const parent = related.find(candidate => candidate.id === item.parent_id)
  const children = related.filter(candidate => candidate.parent_id === item.id)
  const completed = children.filter(child => child.status === 'completed').length
  const progress = t('todo.parent_board_progress', undefined, {
    completed,
    total: children.length,
  })
  if (!parent && children.length === 0) return null
  return (
    <section
      id={sectionId}
      tabIndex={sectionId ? -1 : undefined}
      data-testid="issue-hierarchy-summary"
      className="mb-4 mt-6 space-y-2"
      aria-label={children.length ? t('todo.parent_board_children') : undefined}
    >
      {parent ? (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="issue-parent-link"
          onClick={() => onOpen(parent)}
          title={parent.title}
          className="flex min-w-0 max-w-full items-center gap-1.5 rounded-lg px-1 py-1 text-left text-xs text-text-secondary hover:bg-muted max-md:min-h-11"
        >
          <GitBranch className="h-3.5 w-3.5 shrink-0" />
          <span className="shrink-0">{t('todo.parent_board_parent')}</span>
          <span className="min-w-0 truncate">{parent.title}</span>
          {parent.sequence_number > 0 ? (
            <span className="shrink-0 text-text-muted">#{parent.sequence_number}</span>
          ) : null}
        </ControlButton>
      ) : null}
      {children.length > 0 ? (
        <div>
          <div className="task-detail-workspace-section-head">
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="issue-children-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded(value => !value)}
              className="task-detail-workspace-section-title flex min-h-8 min-w-0 items-center gap-2 rounded-lg text-left hover:bg-muted max-md:min-h-11"
            >
              {t('todo.parent_board_children')}
              <span data-testid="issue-children-progress" className="text-text-muted">
                {progress}
              </span>
              {expanded ? (
                <ChevronDown className="h-4 w-4" />
              ) : (
                <ChevronRight className="h-4 w-4" />
              )}
            </ControlButton>
            {onAddChild ? (
              <div className="task-detail-workspace-section-actions">
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="issue-hierarchy-add-child"
                  onClick={onAddChild}
                  className="task-detail-workspace-ghost-action min-h-11 rounded-md px-2 hover:bg-muted md:min-h-8"
                >
                  <Plus className="h-4 w-4" />
                  {t('todo.parent_board_add_child')}
                </ControlButton>
              </div>
            ) : null}
          </div>
          {expanded ? (
            <>
              <ProgressBar
                className="mb-2"
                testId="issue-children-progress-bar"
                label={progress}
                value={Math.round((completed / children.length) * 100)}
              />
              <ul
                data-testid="issue-hierarchy-children-list"
                className="max-h-56 list-none divide-y divide-border overflow-y-auto overscroll-y-contain"
              >
                {children.map(child => (
                  <li key={child.id}>
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      data-testid={`issue-hierarchy-child-${child.id}`}
                      onClick={() => onOpen(child)}
                      title={child.title}
                      className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-2 text-left text-sm hover:bg-muted md:min-h-9"
                    >
                      <span
                        aria-hidden="true"
                        className="flex h-4 w-4 shrink-0 items-center justify-center"
                      >
                        {child.status === 'completed' ? (
                          <Check className="h-4 w-4 text-success" />
                        ) : (
                          <span
                            className={`h-2 w-2 rounded-full ${child.status === 'in_progress' ? 'bg-text-primary' : 'bg-text-muted/40'}`}
                          />
                        )}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{child.title}</span>
                      <span className="max-w-24 shrink-[2] truncate text-xs text-text-secondary">
                        {child.assignee_agent_name ??
                          child.assignee_team_name ??
                          child.assignee_name}
                      </span>
                      <span className="max-w-[35%] shrink-0 truncate text-xs text-text-secondary">
                        {t(`todo.status_${child.status}`, child.status)}
                      </span>
                      <ChevronRight
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-text-muted"
                      />
                    </ControlButton>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
