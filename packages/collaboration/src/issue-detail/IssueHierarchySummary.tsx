import { ChildIssueStatus } from './ChildIssueStatus'
import type { issueHierarchy } from './issueHierarchy'
import { ChevronDown, ChevronRight, GitBranch, Plus } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import type { CollaborationTranslate } from '../i18n'
import { Button as ControlButton } from '../markdown/Button'
import type { CollaborationIssue, CollaborationProject } from '../types'

export function IssueHierarchySummary({
  project,
  parentItem: parent,
  childItems: children,
  childProgress,
  onOpen,
  onAddChild,
  linkChild,
  unlinkChild,
  translate: t,
}: ReturnType<typeof issueHierarchy> & {
  project?: CollaborationProject
  onOpen(item: CollaborationIssue): void
  onAddChild?: () => void
  linkChild?: ReactNode
  unlinkChild?: (child: CollaborationIssue) => ReactNode
  translate: CollaborationTranslate
}) {
  const [expanded, setExpanded] = useState(true)
  const completed = childProgress.done
  if (!parent && children.length === 0 && !onAddChild && !linkChild) return null
  return (
    <section data-testid="issue-hierarchy-summary" className="mb-4 mt-6 space-y-2">
      {parent ? (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="issue-parent-link"
          onClick={() => onOpen(parent)}
          aria-label={[parent.project_name, parent.title].filter(Boolean).join(' · ')}
          className="flex min-w-0 max-w-full items-center gap-1.5 rounded-lg px-1 py-1 text-left text-xs text-text-secondary hover:bg-muted max-md:min-h-11"
        >
          <GitBranch className="h-3.5 w-3.5 shrink-0" />
          <span className="shrink-0">{t('todo.parent_board_parent')}</span>
          <span className="min-w-0 truncate">
            {[parent.project_name, parent.title].filter(Boolean).join(' · ')}
          </span>
          {parent.sequence_number > 0 ? (
            <span className="shrink-0 text-text-muted">#{parent.sequence_number}</span>
          ) : null}
        </ControlButton>
      ) : null}
      {children.length || onAddChild || linkChild ? (
        <div>
          <div className="task-detail-workspace-section-head">
            {children.length > 0 ? (
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="issue-children-toggle"
                aria-expanded={expanded}
                onClick={() => setExpanded(value => !value)}
                className="task-detail-workspace-section-title flex min-h-8 min-w-0 items-center gap-2 rounded-lg text-left hover:bg-muted max-md:min-h-11"
              >
                {t('todo.parent_board_children')}
                {children.length > 0 ? (
                  <span data-testid="issue-children-progress" className="ml-1 text-text-muted">
                    {t('todo.parent_board_progress', undefined, {
                      completed,
                      total: children.length,
                    })}
                  </span>
                ) : null}
                {expanded ? (
                  <ChevronDown className="h-4 w-4" />
                ) : (
                  <ChevronRight className="h-4 w-4" />
                )}
              </ControlButton>
            ) : (
              <>
                <h3 className="task-detail-workspace-section-title">
                  {t('todo.parent_board_children')}
                </h3>
                <span className="task-detail-workspace-count">0</span>
              </>
            )}
            {onAddChild ? (
              <div className="task-detail-workspace-section-actions">
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="issue-hierarchy-add-child"
                  onClick={onAddChild}
                  className="task-detail-workspace-ghost-action"
                >
                  <Plus className="h-4 w-4" />
                  {t('todo.parent_board_add_child')}
                </ControlButton>
              </div>
            ) : null}
            {linkChild}
          </div>
          {expanded ? (
            <div
              data-testid="issue-hierarchy-children-list"
              className="max-h-56 overflow-y-auto overscroll-y-contain"
            >
              {children.map(child => (
                <div key={child.id} className="flex min-w-0 items-center">
                  <ControlButton
                    variant="outline"
                    size="sm"
                    type="button"
                    data-testid={`issue-hierarchy-child-${child.id}`}
                    onClick={() => onOpen(child)}
                    aria-label={[child.project_name, child.title].filter(Boolean).join(' · ')}
                    className="flex min-h-9 min-w-0 flex-1 items-center gap-2 border-t border-border py-2 text-left text-sm hover:text-focus max-md:min-h-11"
                  >
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${child.status === 'completed' ? 'bg-green-600' : child.status === 'in_progress' ? 'bg-text-primary' : 'bg-text-muted/40'}`}
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {[child.project_name, child.title].filter(Boolean).join(' · ')}
                    </span>
                    {child.project_name && (
                      <span className="shrink-0 text-xs text-text-muted">{child.id}</span>
                    )}
                    <span className="max-w-24 truncate text-xs text-text-muted">
                      {child.assignee_agent_name ?? child.assignee_team_name ?? child.assignee_name}
                    </span>
                    <span className="shrink-0 text-xs text-text-muted">
                      <ChildIssueStatus child={child} project={project} translate={t} />
                    </span>
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  </ControlButton>
                  {unlinkChild?.(child)}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
